class Movie {
public:
  enum State { Inactive, Playback, Record } state;

  void chooseFile();
  void play(const string &filename);
  void record();
  void stop();

  Movie();

  // How the playback that started last fits the connected devices. A movie is the answers to
  // the core's controller polls, in order, and nothing in it says which devices were polled.
  // Played with other devices than it was recorded with, its answers land on other buttons.
  //   polls       the answers read so far
  //   impossible  the answers that were not 0 for a button no pad has (ids 12 to 15 of a
  //               joypad or of a multitap's pad); a movie played as recorded has none
  //   framePolls  the answers read in the frame in hand; lastFramePolls, in the frame before
  //   endFramePolls, fullFramePolls
  //               those two as they were when the movie ran out. A movie was stopped between
  //               frames, so played as recorded it runs out at the end of a frame's polls
  unsigned long long polls = 0, impossible = 0;
  unsigned framePolls = 0, lastFramePolls = 0, endFramePolls = 0, fullFramePolls = 0;
  void polled(SNES::Input::Device device, unsigned id, int16_t value);
  void frame() { lastFramePolls = framePolls; framePolls = 0; }

//private:
  file fp;

  string makeFilename() const;
  int16_t read();
  void write(int16_t value);
};

extern Movie movie;
