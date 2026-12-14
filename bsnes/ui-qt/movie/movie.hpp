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
  //   afterEnd    the polls made after the movie ran out, before the frame it ran out in was
  //               over. A recording is stopped between frames, so it holds every answer of its
  //               last frame: played as recorded it runs out on that frame's last poll and
  //               this is 0. With other devices it runs out partway through a frame's polls
  unsigned long long polls = 0, impossible = 0;
  unsigned afterEnd = 0;
  bool endedThisFrame = false;
  void polled(SNES::Input::Device device, unsigned id, int16_t value);
  void polledAfterEnd() { if(endedThisFrame) afterEnd++; }
  void frame() { endedThisFrame = false; }

//private:
  file fp;

  string makeFilename() const;
  int16_t read();
  void write(int16_t value);
};

extern Movie movie;
